# Migration status

Integration on `feat/unified-libass` as of 16 December 2026. This is a development candidate.
No remote release, package publication, repository archival or production deployment has taken place.

## What moved

| Starting point | Local result |
| --- | --- |
| Native scripts, pins and fallback face | [native](native). The merged Roboto fallback includes Arabic, Hebrew and Thai coverage. |
| Old worker glue and its bitmap protocol tests | Replaced by a TypeScript worker that returns masks, request lifecycle tests and browser pixel comparisons. The frame-counter tool records worker timing, dropped requests and actual screen updates. |
| Reference scripts and fixture data | [conformance](conformance). New 320 x 180 synthetic cases run without a media server. |
| Kotlin subtitle types and compositor | [engine-api](engine-api). Existing package names preserve source imports. |
| JNA, cinterop, font processing, rendering, caches and benchmarks | [engine-kmp](engine-kmp). No player repository dependency. |
| Player-owned Android libraries and Apple download | Removed from the KMP player. The engine stages runtime files from a common release. |
| Web font parsers and style scaling | [engine-web](engine-web/src/fonts). The old helper paths have been removed. |
| Web player and apps | New AssSubtitlesPlugin, worker copying in Vite, video-frame clock when available, subtitle event on item change. Removed committed worker copies. |
| KMP player and Android app | New optional `ass-subtitles` module and plugin. Track changes in both players now follow the core subtitle event. Kotlin caches the published track list to resolve the index. Neither plugin selects a track on item or media readiness. Removed unused third-party bindings. The UI still drives the native renderer with its existing frame clock. |
| Swift renderer | Retained for the interim player. Its former build script now consumes a SwiftPM zip. The new merged Apple archive still requires a Mac build. |
| Older plugins and remote repositories | Both players use `AssSubtitlesPlugin` with id `ass-subtitles`. The former plugin aliases were removed. The web wrapper dependency has been removed. Remote retirement is pending. |

## Local evidence

All six non-Apple native targets below use the candidate source pins for `0.17.5-3`.
The [candidate report](conformance/results/candidate.json) records archive SHA-256 values and the
per-case results. The [older report](conformance/results/local.json) records the release 2 bootstrap.

| Check | Result |
| --- | --- |
| Native builds | Windows x64, Linux x64, Wasm, Android arm64-v8a, armeabi-v7a and x86_64. Each archive matched its second build byte for byte on this host. |
| Native checks | All six passed the provider and dependency checks. Android ELF page alignment passed for all three ABIs. ShellCheck passed for the native scripts. |
| TypeScript engine | Type check and build, 69 unit tests, packaged worker files matched the build. Includes crash recovery, hung render, stale worker, leases and font collections. |
| Kotlin engine and API | 20 API tests, 138 JVM tests and 106 Android host tests passed. |
| KMP player | 1,638 core, 557 video and 45 plugin JVM tests passed. Three extra runs of the plugin and selected player regressions passed, including the 72 million character script. The 40 Android host tests and JVM API check for the plugin passed. |
| Android 14 x86-64 emulator | 107 engine tests passed, including mask hashes for all 6,924 frame samples. |
| Android app | Debug APK built. All three native libraries in the APK matched the staged binaries. VideoPluginRegistrationTest verified the plugin set after setup on the emulator. |
| Web core and player | Type checks passed. Core had 3,201 passes and three existing todos on backend events. All 1,538 video player unit tests passed. |
| Browser player | All eight subtitle Playwright tests passed in both Chromium and Firefox. Three overlay and playlist tests passed in Playwright WebKit on Windows. These use the bundled worker and generated local media. Switching between three items verifies one ASS fetch per selected episode and none on the third after turning captions off. The overlay test checks clearing and disposal. A second test reads video and cue colours after pause, resume and a backwards seek. |
| Web app and Cast | 28 selected web app tests and 1,611 Cast tests passed. Both type checks, the Cast build and CSS check passed. |
| Wasm versus Windows JVM | 6,924 sample times, identical mask hashes and positions. |
| Headless Chrome WebGL2 versus JVM CPU pixels | 6,924 sample times, maximum absolute difference 0. Forcing WebGL context loss also exercised the Canvas 2D fallback. |
| Ubuntu 24.04 libmpv versus Windows JVM | 6,924 sample times, maximum difference 1 on black and reconstructed alpha, no failures. |
| Local Maven packaging | 106 files across 12 publications, with version and SHA-1 checks. Release signing has yet to run. |
| Duplicate check | See [debt.json](contract/debt.json) for the nonzero baseline and [debt.py](contract/debt.py) for exact scope. |

The browser check covers a headless browser. Hardware acceleration on a particular GPU is unproven.
The independent reference uses libmpv 0.37.0 built from its pinned source with the staged Linux libass,
verified through the loader map. The corpus contains six static cases sampled every second and six moving
cases sampled at 24, 30 and 60 fps. Every sequence includes the final clear at ten seconds.
The Android hash list is a regression fixture derived from a JVM run.
The browser player media fixtures were made with the installed FFmpeg via `NOMERCY_FFMPEG`.
For the local browser check, generate the media with `node scripts/generate-e2e-fixtures.mjs` in the web video player,
then run `corepack yarn run -T playwright test e2e/subtitles-libass.spec.ts`.

## Web playback timing

The [initial run](conformance/results/timing-before.json) matched 580 of 643 screen captures.
In the remaining 63 captures Chrome displayed the next video frame with the previous overlay.
The player now draws readable SDR video and its ASS masks in a single canvas update.
The [new run](conformance/results/timing.json) matched **1,156 of 1,156** captures in four
six-second runs from five seconds into the same local 1280×720 clip at 24000/1001 fps.
Each run showed 145 distinct video frames. CDP can record several screen updates per video
frame. The totals include every capture, including repeated frames.

Across those runs and the 0.5×, 1.5×, 2×, moving-sign and Canvas 2D cases, all 2,866 captures
had offset zero. No renderer callback was skipped because of a pending request. The two
negative controls returned the planted offsets of −1 and +1 in all 289 captures per control.
The check fails on an unreadable number, an unexpected offset, insufficient playback progress,
a missing capture, a skipped callback or a fallback to separate layers.

[Additional measurements](conformance/results/timing-extra.json) include the first successful
Chrome run and a variable-frame-rate sample (215/215). Two Chromium runs through the player
itself included a pause, a seek while paused and ten more seeks at 500 ms intervals. All 724
screen captures matched. A separate six-second check matched 236/236 captures in Chrome.
These totals are separate from the Chrome suite.

The [original Firefox seek test](conformance/results/timing-before-firefox.json) showed
subtitle 120 on video frame 119. At the 5,000 ms seek target, Firefox reported the target
instead of the sample start at 4,963.29 ms. The presenter now recovers this time from MP4
sample tables. During testing the first callbacks after resuming sometimes still referred
to the paused sample even though Firefox had already decoded new pixels. The presenter now
retains the paused picture with its matching masks until the sample changes.
All 1,889 timestamps in the two local clips agreed with FFprobe to within
one microsecond, including reordered pictures and variable frame durations.

In Firefox 159.0 the two six-second repeats after seeking to 5 s matched all 275 screenshots.
The [new Firefox regression suite](conformance/results/timing-firefox.json) captured the paused
image before resuming and at the end of playback as well. Four fresh runs from 5 s matched 562/562 screenshots. Playback
from zero and an exact frame boundary at 10.01 s brought the total to 853/853. The early and
late controls detected the expected offset on every screenshot.
Two further runs through the actual player matched 353/353 screenshots across pauses and
eleven jumps per run. Native seeks now invalidate the clock even if the player transport
was bypassed. Pausing keeps the presentation time of the last video callback.

A later live-seek check reproduced a one-frame error, including on the first frame after
a jump to 45 seconds. The player now waits for a new frame callback during playback when
the browser supports it. The presenter reconciles the counter with the first indexed sample
and retains the picture for repeated timestamps. Five consecutive [player runs](conformance/results/timing-player-seeks.json)
completed 55 seeks with 952/952 screenshots aligned. These results cover the generated MP4 fixture.

In a [separate Chrome run on a 60 Hz desktop](conformance/results/timing-chrome-60hz.json),
all 2,211 screenshots matched and both planted offsets were detected in all 472 controls.
The 1.5× and 2× runs failed the playback progress check. Chrome dropped 6 and 11 frames
respectively and the recorder saw 209 and 270 distinct pictures. Keep these failures
separate from the earlier timing suite below. High-speed playback still needs verification
on the target machines.

A separate Firefox stress test exposed callbacks arriving ahead of the visible frame at
accelerated speeds. From a known paused sample the player now advances through the MP4
table by the change in the browser's video frame count. Earlier 2× runs missed a callback
while the renderer was busy. The player now pins one waiting picture at notification time.
If sustained load replaces a waiting picture, the timing check fails.

In three initial repeats at 2× the player handled 788/788 callbacks and the counters matched
on 417/417 screenshots. The separate [speed regression](conformance/results/timing-firefox-speed.json)
matched all 151 screenshots at 1.5× and all 431 at 2×. Every one of its 1,012 callbacks completed.
In the last run the test deliberately held one render until the next notification. The queue
absorbed that overlap and all 261 callbacks completed with 137/137 screenshots aligned.
Across all three suites, 4,301 captures matched at offset zero, 877 captures showed the planted
one-frame offsets, and all 3,900 callbacks completed. Three callbacks were queued. No waiting
picture was replaced and the browser quality counters reported no dropped video frames.
Callback counts exclude source frames the browser never announced.

The Clear Key test in [Chrome](conformance/results/clearkey.json) and
[Firefox](conformance/results/clearkey-firefox.json) creates a local CENC-encrypted
test pattern with FFmpeg and Shaka Packager. It checks the visible video and subtitle colours at
five points per browser during playback and after seeks. The media key was usable and the presenter never
tried to copy a protected video frame. This tests overlay behaviour, with no frame-offset proof
for protected sources or coverage of Widevine, PlayReady or FairPlay.

The Playwright WebKit build on Windows exposed neither VideoFrame nor
requestVideoFrameCallback. The coarse clock test verified the first cue, second cue, pause,
backward seek and clearing in WebKit. It also passed with frame callbacks disabled in Chromium
and Firefox. Safari still needs testing on Apple hardware.

The Chrome suite checks the relative timing of the visible counters in headless Chrome on Windows.
Audio latency, hardware performance, overlay-only frame accuracy and the nine-client runs on movie
17473 remain unverified. See [the presentation contract](contract/ENGINE.md) for fallback conditions.

To repeat, use Node 24, Python with NumPy, FFmpeg and Chrome. Run from the engine repository
after building the web engine. Use a fresh output directory for each run. Append `--quick`
for one normal-speed measurement. The output includes all PNG captures, per-capture pairs
and a summary in `timing.json`.

```sh
mkdir -p build/counter
tool=conformance/tools/frame-counter
python3 "$tool/gen-ass.py" build/counter
python3 "$tool/gen-clip.py" build/counter/fixture.mp4
CHROME_CHANNEL=chrome python3 "$tool/check-web.py" build/counter/check
```

For Firefox, install the browser with the engine's Playwright version. The suite takes
a separate screenshot of the paused frame before each resume. It then samples page
screenshots during playback. Both suites require six seconds of wall time and the requested
interval of media time. Each run also includes a final paused screenshot. Unlike CDP
these samples do not cover every screen update.
The tests require the expected initial frame number, playback across the requested interval
and the correct offset on every screenshot.

```sh
(cd engine-web && npx playwright install firefox)
python3 "$tool/check-web.py" build/counter/firefox --browser firefox
python3 "$tool/check-web.py" build/counter/firefox-speed --browser firefox --speed
```

### Issue 11 timing checks

[Local results](conformance/results/timing-issue-11.json) use generated clips. On Chrome, the
original capture logic with ten live jumps injected matched 212/230 pictures on H.264 and
241/257 on HEVC. The recorder now invalidates its clock on each seek. The presenter keeps the
previous picture and masks together while waiting for the new picture. Six repeat captures
matched 1,343/1,343 pictures across 60 jumps. Five player runs matched 911/911 across 55 jumps.

On Firefox, the local HTTP server advertised bytes beyond the end of the H.264 copy.
Limiting the response to the remaining bytes let the presenter read the MP4 sample table.
The local offset was +1 for 13 pictures. With the corrected server, five plain playback runs
matched 595/595. The [reported −4 to −2 on movie 17473](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11#issuecomment-7709497928)
is a separate playback case. The exact H.264 copy was deleted.
Separate Firefox player stress runs matched 528/532 on 720p and 216/319 on 1080p. On 1080p
only 12 of 22 jumps completed. Some seeks took longer than the 500 ms between commands.

The [Firefox follow-up](conformance/results/timing-firefox-followup.json) separates visible
alignment from seek completion. The same 500 ms schedule on the updated player gave
584/584 matches and 33/33 completions on 720p, then 347/347 matches and 12/22 completions
on 1080p. Both 1080p Firefox runs failed the full gate. The first seek to 20 seconds took
896 and 967 ms. Direct changes to `video.currentTime` can replace a pending native seek.
Chrome matched 194/194 on 1080p with 11/11 completed. A separate Firefox diagnostic
on the original 1080p clip spaced jumps 1,250 ms apart. All 11 jumps completed, but
only 307/310 captures matched. After the jump to 11 seconds, video samples 267, 268
and 270 had subtitle counters one frame behind. The longer interval is diagnostic only.
Frame-exact 1080p playback is still an open release gate.

[Additional runs and final verification](conformance/results/timing-firefox-repeats.json)
include two more 720p runs and three more 1080p runs on the first revision. Together these
gave 973/977 matches on 720p and 870/870 on 1080p. A diagnostic with repeated jumps showed
an early RGB callback overtaken by two frames while the player waited to capture the picture.
The presenter now leaves the last pair on screen until a fresh callback arrives in this case.

The five new 500 ms runs per resolution gave 973/973 matches and 55/55 completed seeks on 720p
and 866/866 matches and 30/55 completed seeks on 1080p. The five 1080p runs still failed
the full gate. The separate 1,250 ms diagnostic gave 311/311 matches with 11/11 completed.
These tests use generated MP4 files and do not resolve the original movie or episode reports.

For comparison a new H.264 encode of the 1080p counter with a shorter keyframe interval
matched 160/160 and completed 11/11 in Firefox. This changes the input and is a diagnostic
only. Reproduce it from the long GOP counter with the same ASS file.

```sh
ffmpeg -i 1080.mp4 -c:v libx264 -bf 3 -g 24 -threads 5 -preset veryfast -fps_mode passthrough \
  -video_track_timescale 16000 -c:a copy 1080g24.mp4
```

To investigate [issue 11](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11),
use the same counter video and matching ASS in both browsers. Set `CLIP` and `ASS` to their paths.
The example uses a six-second recording at 1×. Run it with a fresh `dest` each time. For plain
playback omit the entire `--seeks` option. Only use targets inside the clip.

```sh
dest=build/counter/chrome-jumps
CHROME_CHANNEL=chrome node "$tool/web-screencast.mjs" --kit engine-web/dist \
  --clip "$CLIP" --ass "$ASS" --font conformance/testdata/golden-ass/fonts/dejavu_sans.ttf \
  --browser chrome --out "$dest" --from 5 --seconds 6 --seeks 8,2,11,4,9,7,3,10,5,12
python3 "$tool/read-offsets.py" "$dest/shots/s%05d.png" --crop-left 20,130,512,32 \
  --crop-right 748,130,512,32 --quiet --pairs "$dest/pairs.txt"
```

Use `--browser firefox` for the comparison. The script schedules jumps 500 ms apart and
records seek completion, the browser clock, the first decoded frame format and timestamps
in `timing.json`. The `interrupted` field counts callbacks during decoder flushes. The
recorder keeps taking screenshots through those intervals. Compare every row of `pairs.txt`,
including paused and repeated pictures. A missing seek completion fails the capture.
Use `node --test "$tool/media-range.test.mts"` to check the local MP4 range server.

To test the actual player, finish the sibling web player build below and use the same
fixtures and Firefox installation. From the engine repository, run the following command with a
fresh directory for every repetition.

```sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/counter/player-seeks
```

The check starts the local Vite server, pauses, seeks to 20 seconds and then makes ten live seeks
500 ms apart. It records every screenshot, checks playback progress and all eleven seek completions,
and writes `pairs.txt` and `timing.json`. Any unreadable or mismatched pair fails the run.
For Chrome add `--browser chrome`. To test a different counter clip, add `--clip "$CLIP" --ass "$ASS"`.
The player test needs at least 46 seconds of video. Use `--player-root` to select another web
player checkout. The recorder can also load the original plugin for historical comparisons.
Use `--interval-ms 1250` only as a separate diagnostic for slow decoding. The standard
run uses 500 ms. A canceled seek still fails the test even if every visible pair matches.

On Windows, compare Firefox with a fresh temporary profile that disables the
[low latency mode of the WMF decoder](https://github.com/mozilla-firefox/firefox/blob/main/dom/media/platforms/wmf/WMFVideoMFTManager.cpp#L230-L239).
Run both commands with the same clip and ASS file. The second command sets only
`media.wmf.low-latency.enabled=false` in the test profile. The website cannot set
this Firefox preference. Each report includes `firefoxUserPrefs`. Keep the two
results separate. Both commands use the same timing and scoring rules.

```sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/counter/standard \
  --browser firefox --clip "$CLIP" --ass "$ASS"
node conformance/tools/frame-counter/check-player-seeks.mjs build/counter/buffered \
  --browser firefox --clip "$CLIP" --ass "$ASS" --firefox-wmf-buffered
```

### Firefox on Windows with the updated presenter

The [Windows comparison](conformance/results/timing-firefox-wmf.json) uses the same
source counters and 500 ms interval. Revision `9aa7686` passed five 720p runs. All
520 captures on the original 1080p video matched, but Firefox completed 18 of 33 seeks.
The separate buffered profile completed 55 of 55 seeks with six mismatches near 45 s.
At that boundary a callback can arrive more than one sample ahead, or the decoder
counter can change while the presenter waits for a picture. Revision `fca9cc8` also
checks the clock after a delayed capture. The following totals include every run on
that revision in this comparison.

| Browser and generated clip | Matching captures | Completed seeks | Passed runs |
| --- | ---: | ---: | ---: |
| Firefox 720p | 984/984 | 55/55 | 5/5 |
| Firefox 1080p | 523/523 | 18/33 | 0/3 |
| Firefox 1080p, 24-frame keyframe interval | 470/472 | 33/33 | 2/3 |
| Firefox 1080p, 24-frame keyframe interval, no B-frames | 822/823 | 55/55 | 4/5 |
| Firefox 1080p, temporary buffered WMF profile | 759/760 | 55/55 | 4/5 |
| Chrome 1080p | 197/197 | 11/11 | 1/1 |

A plain video element with the original 1080p file, no player and no screenshots
completed 6 of 11 seeks. The first seek took 808 ms. With just the WMF preference
changed, the same control completed 11 of 11. The server can provide a rendition with
more frequent keyframes to reduce the amount of video Firefox must decode per seek.
Keep both diagnostics separate from the original clip with default settings.
The original 1080p test still fails. In the buffered profile, capture 75 in
`verified-wmf-4` showed picture 1080 with subtitle 1079. With the shorter keyframe
interval, captures 129 and 130 in `verified-short-3` showed picture 289 with
subtitle 288. The original film and episode checks on the media server remain open.

#### 1080p test rendition for Windows Firefox

To test a server-side alternative on this 24000/1001 fps counter, keep the short
keyframe interval and turn off B-frames. This removes frame reordering. The output
is larger and requires a separate encode. Use a new file and the original `1080.ass`.
All 1,439 decoded presentation timestamps matched the input in the test copy.
The browser settings, jump interval and scoring rules stay unchanged. Capture 111
in `verified-nob-5` showed picture 726 with subtitle 725 after the seek to 30 s.

```sh
ffmpeg -nostdin -n -i 1080.mp4 -c:v libx264 -bf 0 -g 24 -threads 5 -preset veryfast \
  -fps_mode passthrough -video_track_timescale 16000 -c:a copy 1080g24-no-b.mp4
node conformance/tools/frame-counter/check-player-seeks.mjs build/counter/short-no-b \
  --browser firefox --clip 1080g24-no-b.mp4 --ass 1080.ass
```

### December 15 timing retest

The historical results above describe earlier revisions. Use the same input, target sequence
and viewport on both sides of a comparison. The following Windows tests use generated
24000/1001 fps clips. We have no same-file verdict for the 1080p copy of item 17473.

| Test | Equal counters | Completed jumps |
| --- | ---: | ---: |
| Firefox 159.0, 1080p viewport, plain playback for 20 s | 262/262 | n/a |
| Firefox, same video, minimum 80 ms render latency | 286/286 | n/a |
| Firefox, 1080p long GOP, 10 and 24 jumps | 274/274 | **18/34** |
| Firefox, separate 24-frame GOP without B-frames | 266/266 | 34/34 |
| Chrome 158, 1080p long GOP | 208/208 | 10/10 |
| WebKit 27.2, macOS 26.5.2 arm64, 720p playback | 189/189 | n/a |
| WebKit, same Mac and clip, live seeks | 191/191 | 10/10 |

The Firefox results above use `60eb687`. The two series use a 500 ms interval.
The long-GOP run still fails seek completion. The same symptom occurred with a bare video element.
Under forced render latency, 249 waiting notifications were superseded. The equality counts
describe visible pictures only. The Mac used `8944636` and the checksum-pinned bootstrap
worker. WebKit reported 52 and 41 dropped frames respectively. No presenter notification
was superseded in these runs. [WebKit CI and screenshots](https://github.com/NoMercy-Entertainment/nomercy-libass/actions/runs/49480721309)
cover Playwright WebKit. The Safari app remains a separate check.

For the generated WebKit test run `python3 "$tool/check-web.py" build/counter/webkit --browser webkit`.
For the 1080p capture add `--viewport 1920x1080` to the recorder and `--scale 1.5` to the
counter reader when the strips occupy the same relative positions as the 720p fixture.
Use `--timing "$dest/timing.json"` on the reader for measured screenshot receipt times.
These are wall times since the first received screenshot. They do not measure display latency.
Add `--render-delay-ms 80` only for a separate slow-render test. Record plain playback
first, then repeat with each target list. Leave enough time for the final jump.

```sh
# Six seconds for the first sequence and fourteen for the second
jumps10=8,25,11,45,19,7,30,20,45,12
jumps24=$jumps10,15,20,8,2,11,4,9,7,3,10,5,12,18,23
```

### Delayed font check

After building the web engine with the staged worker, run the following in `engine-web`
with Chrome and Playwright Firefox installed.

```sh
node test/font-playback.ts
BROWSER=firefox node test/font-playback.ts
```

This loads 26,433 synthetic events, blocks the manifest until a paused line has rendered
and checks that its masks change after Gelasio arrives. It counts requests and rejects
browser errors. The timings start at engine creation and exclude app startup and subtitle
selection. They cannot establish where time was spent before a live app selected its track.

### Fragmented MP4 and MediaSource

After a seek Firefox can announce the seek target instead of the start of the displayed
sample. An HLS integration can supply the original presentation timestamps to the presenter.
Create one clock per attached video. Feed complete initialization and media segments in
append order, after any timestamp adjustment by the transmuxer.

~~~ts
const clock = FramePresenter.mediaSource(video);
// Each time the application appends a segment in segments mode
clock.append(bytes, buffer.timestampOffset);
buffer.appendBuffer(bytes);
// When the corresponding range is evicted
clock.remove(startSeconds, endSeconds);
// On detach or replacement
clock.dispose();
~~~

The clock reads MP4 timing boxes only. It retains up to 65,536 timestamps in 256 ranges.
The presenter looks up the sample on pause, resume and discontinuities. Unsupported tracks
and missing ranges keep the supplied clock. The HLS player wires these events automatically.
Native HLS and opaque MediaSource URLs alone do not provide the segment bytes.

### Protected playback checks

The Clear Key test needs the selected browser, Python Playwright, Pillow, FFmpeg and Shaka Packager.
Pass the path to the executable if it is outside PATH.

```sh
python3 "$tool/check-clearkey.py" --packager packager --output build/counter/clearkey.json
python3 "$tool/check-clearkey.py" --browser firefox --packager packager --output build/counter/clearkey-firefox.json
```

## Reproduce the local integration

For the timing and device retest, check out `feat/unified-libass` in the engine, both
players and both apps. The exact revisions are in [issue 11](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11). Source revisions before the migration were
`78ad5d3` (libass), `8b9c8c5` (web player), `f76c0d4` (KMP player), `59c7862` (web app)
and `1e027e9` (KMP app, based on `feat/sdui-kit`). The web app had no corresponding SDUI branch.
Keep web app changes isolated until the coordinated integration window.

1. Follow [the build instructions](README.md) to stage native archives and build both engines.
2. In the web player, run `corepack yarn install --immutable --mode=skip-build`. Run `corepack yarn build`
   in `packages/core` and then in `packages/video-player`.
3. Install the web app with `corepack yarn install --immutable --mode=skip-build`. Yarn portals link both built
   player packages and the sibling engine directly. Rebuild the relevant package after changing its source.
   Remove local resolutions when exact published packages become available. Web CI builds the same workspaces
   with the pinned release 2 bootstrap worker. Use candidate native builds for device comparisons.
4. The KMP player includes the sibling engine build for development. For Android integration set
   `-PsubtitleRepository=<absolute path to nomercy-libass/build/maven>` on both player and app.
   Publish the Android and KotlinMultiplatform publications to StagingRepository for core, core:testing, video-player, video-player:ass-subtitles,
   music-player and both ui-compose modules. This is a local Maven directory.
5. The app also needs the SDUI dependencies. Use its `scripts/sdui-publish` init script for Rune and the Compose kit.
   Local runs used `-Dmaven.repo.local=<same absolute path>` for isolation. Rune master `5c0cf5e` supplies the realtime API missing from the kit's pinned submodule. The kit uses the metadata exclusion in
   the app's own publish script because its common metadata cannot resolve `captureToImage`.
6. For an Android emulator with no other devices attached run `./gradlew :engine-kmp:connectedAndroidDeviceTest`.
   On macOS stage the candidate archives, produce the Swift package, then run `bash apple/Scripts/install-libass.sh` in the app before Tuist.

## Open release gates

[Device and DRM test issue 11](https://github.com/NoMercy-Entertainment/nomercy-libass/issues/11)
tracks access, the original test title and commercial DRM checks. The local browser tests
used generated media. The candidate has not been published.

- Verify static linking in the consuming app, macOS JNA, Kotlin native API dumps and playback on iOS and tvOS. The [SwiftPM package builds](https://github.com/NoMercy-Entertainment/nomercy-libass/actions/runs/49479677286/job/152319840594) passed for both generic simulator destinations.
- Complete the contract differences listed in [ENGINE.md](contract/ENGINE.md). Test low-memory devices, delayed fonts, colour handling, GPU recovery, timing and long playback.
- Verify identical title playback at identical sizes on web, Cast, Android phone, Android TV, Windows, Linux, macOS, iOS and Apple TV. Include actual hardware and video timing measurements.
- Reduce duplicate blocks, run remaining quality checks and inventory compatibility aliases before retiring repositories.
- Rehearse the full tag build, verify npm trusted publishing and the signed Maven mirror, remove local dependency overrides and coordinate the SDUI and core releases.
