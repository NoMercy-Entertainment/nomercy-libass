# Episode frame counter

These tools use the renderer inputs supplied for issue #11. Unpack the trusted
bundle outside the source tree. Keep the tracks, fonts, video and recordings
private. Use a new directory for each run. Python 3, FFmpeg and ffprobe are
required for the reference video. Install numpy and fonttools in your Python
environment.

## Check native seeks and the first paired picture

Use the clear counter and adjacent player described below. To exercise
ten live jumps at 350 ms intervals after the initial paused seek, run

```sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/clear-seeks --browser firefox --interval-ms 350
```

Repeat with Chrome and a fresh output directory. For an alternative
generated clip with the same bars, supply both `--clip` and `--ass`.
The capture viewport is 1280 × 720 even for a 1080p source.

In `timing.json`, `requests`, `starts`, `seeks` and `paints` use the page
clock in milliseconds. Each event has a zero-based request number.
`onTarget` counts requests with exactly one native seeking and seeked
event and a final position within half a second of the target.
A missing event affects its own request. The run still requires a complete
sequence of both kinds of events in request order (`ordered`).
`submitted` counts requests whose first paired canvas submission lies
within the same tolerance after seeking starts and before another request.
Each clipped paint must use a capture from its own request. A missing
first paint or missing capture appears in `previews.changes` with the
reason `missing-paint` or `missing-capture`, without a guessed timestamp.
A late event cannot satisfy two visits to the same position. Both counts
must cover every request. `observations` reports the first media timestamp
and the delay from the request to that submission. A submission does
not prove a display refresh. The screenshot comparison still checks
every captured pair, including during seeks.

## Inspect every composite after resuming in Firefox or Chrome

Use the generated clear 1280 × 720, 24000/1001 counter at
`build/counter/fixture.mp4` and `build/counter/counter.ass`, a built web
engine and the adjacent web player linked to that engine. With Playwright
Firefox installed, run from the libass root into a new directory.

```sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/resume --resume
```

For 1080p, scale the same test pattern and keep the original ASS script.
The player scales the ASS drawings from their script resolution. This test
checks both the decoded and rendered dimensions before reading any pixels.

```sh
ffmpeg -n -i build/counter/fixture.mp4 -vf scale=1920:1080 -c:v libx264 -crf 14 -g 24 -c:a copy -movflags +faststart build/counter/fixture-1080.mp4
node conformance/tools/frame-counter/check-player-seeks.mjs build/resume-1080 --resume --resume-height 1080
```

Add `--browser chrome` to run either resolution with installed Chrome.
Use a fresh output directory for each run. The report records the engine,
browser version and requested dimensions.

The six runs start at 5, 8 and 12 seconds. Each position plays for six
seconds with regular video callbacks and again with playing callbacks
suppressed. The test reads a single row from the player's output canvas
on every submission. It accepts only the generated clear fixtures. The
protected playback tests use a separate path without canvas reads.

Keep `timing.json`. It includes every picture number, ASS number, media
time and elapsed time. Each run needs all 144 moving pictures after the
paused sample, matching codes and timestamps, no reversals or browser
drops, and no interval above 60 ms from play to the first change or
between changes. Repeated submissions never restart this interval.
Playback must cover the full six seconds of media time. The test keeps
sampling through startup delays and fails if the wall time from the play
request reaches 6200 ms. Both the commit and readback limits still apply
during startup and until the end of the measurement.
The request log records when the player asked for each render, the
reported submission and display deadlines when available, and the count
used for recovery. Times are in milliseconds from play, except for media
timestamps. Each paint records `beforeCommit`, `committed` and `elapsed`
after submitting the row copy. Each entry in `lateTransitions` names both picture
codes and the zero-based paint index where the transition ended.
`lateCommits` uses the return time of the drawing call before readback.
Both intervals must meet the 60 ms limit. `longestReadbackMs` measures
the slowest individual row submission. Missing or decreasing times
invalidate a run, including on redraws.

For both resume and clipped seeks the WebGL reader copies the bar row
from the current framebuffer into its own slot before the next draw.
The CPU retrieves and decodes all slots at the end. `readback.mode`
identifies this path as `pixel-pack` and `readback.drainMs` measures the
final transfer and decoding time separately. Canvas 2D still reads
synchronously. Invalid rows, changed surfaces and failed transfers cannot
pass. These reads apply only to the generated clear counter.

Results measure the canvas under readback load. They cannot establish
physical display timing. Keep the existing screenshot and device tests.

## Separate WebKit frame delivery from visible alignment

Run `python3 check-web.py <new-output> --browser webkit --controls` on the Mac
with the generated counter, built engine and Playwright WebKit. The two
screenshot tests still require every sampled pair to match. Eight further
runs alternate video only, presenter, presenter and video only. Each uses
normal playback and the same ten seeks without screenshots. Their traces
do not count as visual matches or contribute to `passed`.

At 1x on the 23.976 fps counter, `cadence` flags browser-reported drops,
skipped work, missing callbacks and intervals over 60 ms within a continuous
segment. A seek boundary starts a new interval. A timestamp at least
250 ms from the video clock is a separate failure. Its adjacent intervals
cannot measure playback speed. Missing callback counts are still recorded.
`OBSERVED` means these counters show no such problem. It cannot certify every displayed frame.
Incomplete timestamps or insufficient observations are reported separately.

## Check the playback timeline

The counter starts at video time zero. With the same frame numbers and a
first video PTS of +83 ms, a zero-based ASS counter leads by two frames at
23.976 fps. Check the actual rendition supplied to the TV after packaging.
For a segmented stream use its video playlist or the init segment joined
with the first media segment.

```sh
python conformance/tools/frame-counter/ep-rounding.py SERVED_VIDEO fixture.ass
```

Use the full video for the event count check. A partial segment can only
confirm the time origin. The episode recipe now passes `--zero-based` to
the encoder and timestamp comparison. It subtracts the first decoded
picture's time from both streams and checks each output PTS against the
source timeline. Direct encoder calls keep the original timestamps by
default. Regenerate or repackage offset test media before collecting
timing evidence. Leave the authored ASS timings unchanged.

## Silent reference video

Run from the repository root. The optional duration limits the video. Omit
it for all 34,080 frames.

```sh
python conformance/tools/frame-counter/ep-pattern.py INPUTS OUT --seconds 240
```

This reads only `frames.csv`, `unstamped-full.ass` and `fonts-free/`. The
generated `fixture.mp4` uses a 1920×1080 test pattern, H.264 and no audio.
The clock starts at zero. The generator verifies each relative timestamp
against the 24000/1001 cadence and refuses a different timeline. Use
`fixture.ass` with `fonts/` or play the same file with `unstamped.ass` to
remove the counter. Both tracks retain the ASS sizes. Font substitution
can change glyph widths. The original source recipe without `--pattern`
uses real media, audio and fonts.

### Run the moving sign in the Firefox player on Windows

Generate at least 162 seconds with the current `ep-pattern.py`. Use a fresh
output directory for each run. Keep the 1080p test window unobstructed
as described in the Firefox window instructions above.

```sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/episode-firefox --browser firefox --player-root ../nomercy-player-web --clip OUT/fixture.mp4 --ass OUT/fixture.ass --clipped-seeks --clear-height 1080 --firefox-window --firefox-refresh --episode-scene
```

This loads the TTF and OTF files in `OUT/fonts`, seeks to 20 s and then
plays from 116.116 s for 45 s plus the final observation period. The sign
crosses the main video code near 119 s. Both readers use the two smaller,
complementary video codes at the top and the normal ASS code on the right.
The test disables the desktop controls because their gradient covers the
top codes. The window probe samples the top 243 pixels and retains numbers
only. A damaged or missing copy fails the check. Older patterns without
both codes must be regenerated. The test leaves the renderer unchanged.
The report lists missing pictures separately for the scene (2784–3861)
and the moving sign (2839–2907), both on the canvas and in the window.

Keep `timing.json`, `pairs.txt` and `surface.csv`. For each paint, compare
`events[captureIndex].at`, `begin` and `at` to separate capture-to-commit
time from the commit itself. Window delivery and the 60 ms checks remain
independent. This is a silent pattern with substitute fonts.

Run a reference proof with a fresh output directory (Bash, 4 seconds):

```sh
bash conformance/tools/frame-counter/ep-recipe.sh --pattern INPUTS PROOF 4
```

The proof checks the clean video stamp, the subtitle stamp, two deliberate
one-frame offsets and luma outside the stamp boxes. Right minus left is the
signed offset. A negative value means late. The first stamp in the delayed
case stays at zero. Its raw difference remains visible in the report.

## Browser playback through MediaSource

Build engine-web and install its Playwright browsers. Use a generated H.264 fragmented MP4
counter and its matching ASS and font. The clear clip and its encrypted copy must have the
same sample timestamps. Pass the file directly to the fixture. The command below uses the
stage presenter and starts at five seconds, inside a sample for a 24000/1001 fps counter.

~~~sh
node web-screencast.mjs --kit ../../../engine-web/dist --clip "$clip" --ass "$ass" \
  --font "$font" --out "$out" --browser firefox --mse clear --mode stage
python read-offsets.py "$out/shots/s%05d.png" --crop-left 20,130,512,32 \
  --crop-right 748,130,512,32 --timing "$out/timing.json" --pairs "$out/pairs.txt"
~~~

Repeat with Chrome and fresh output directories. For the generated CENC copy use
`--mse clearkey` with the public synthetic key and key ID in check-clearkey.py.
Use the generated single-track Shaka counter with 8-byte IVs and subsample
encryption throughout, including the first fragment (`--clear_lead 0`).
The separate four-second colour test (`check-clearkey.py`) uses ffprobe
to check that all 96 video packets carry encryption metadata.
Check that the key was usable and that
`reads` and `paired` were zero. Compare every captured pair, including missing counters,
and report distinct video frames and dropped frames separately. A usable key and the
five colour checks alone do not establish frame alignment. Firefox screenshots sample
the page and may miss intervening pictures.

### Check clipped seeks on the clear 1080p counter

Use ffprobe and the generated clear 24000/1001 counter with its matching ASS. Run from
the libass repository with the player and engine built as described below.

~~~sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/clipped-firefox --browser firefox --player-root ../nomercy-player-web --clip build/extra-check-11/gop48.mp4 --ass build/extra-check-11/counter.ass --interval-ms 350 --clipped-seeks
~~~

The default viewport is 1280×720 even when the input file is 1080p.
Append `--clear-height 1080` to test at 1920×1080 with a fresh output
directory. This option also works with ordinary clear seeks using explicit
`--clip` and `--ass`. It checks the canvas dimensions and scales the
screenshot crops. Both dimensions are recorded in `timing.json`.
At 1080p ordinary runs repeat the ten jumps twice after the initial
position. This keeps the same interval and minimum screenshot count.

This run requests 74 positions, including 36 visits to 45 seconds. At that
position picture 1078 has just 3.292 ms left. Firefox may already expose
picture 1079. The test checks the two bar codes on every canvas update
after the first request as well as the usual screenshots. Reading the
canvas adds work. Run the ordinary seek test separately for comparison.

Check `previews` separately from `delivery` and `screen`. The latter two
start with the first submitted picture, so they cannot detect an early
advance on that picture. For each seek, `previews.exact` counts an exact
match to the sample containing the requested position. `previews.changes`
keeps every difference, with the time remaining at capture. An immediate
successor can already be due within the 4 ms upload margin, but never
counts as exact. A missing, old, premature or skipped preview fails the
run. The timestamped path includes the movie’s initial empty edit. For
example, with an 83 ms edit, picture 1076 ends at 45,002.875 ms.

When two events share a browser timestamp, the recorded `sequence` proves
whether a paint happened before the next request. Without that evidence
a paint at the next request time fails the check.

Keep `timing.json` and `pairs.txt`. A nonzero exit indicates failure.
`failedPaints` lists zero-based entries in `paints`. For each submitted pair,
`captureIndex` points into `events` at the RGB capture, including the clocks
before and after capture. The raw `timestamp` is the VideoFrame value and
can lack subsecond precision. Compare the decoded picture and subtitle
with `mediaTimeMs`. Timestamped packets include the initial MP4 edit measured
as `movieStartMs`. The untimed Firefox RGB counter starts at zero.
The draw time `at` and row submission time `sampledAt` use the page
performance clock. They do not measure physical display latency.

The clipped run also requires zero browser drops and continuous picture
delivery. `delivery` reports skipped picture numbers, reversals and intervals
over 60 ms between distinct pictures within each request. Repainting an
unchanged picture does not restart this interval. The first request starts
paused. Its first interval starts at the play request (`resumedAt`) if the
preview was already visible. The reader checks the preview and its successor. `confirmed` tracks
the seek and pair checks separately. Use the top-level `passed` for the
complete result.

For clipped seeks, `screen` compares the ordered sequence of picture
changes on the canvas with the sequence in the recording. It collapses
repeats and excludes the initial playback around 5 seconds before the
paused seek to 20 seconds. A repeated visit needs a separate observation.
`missed` lists submissions absent from the capture. `unexpected` lists
changes seen only in the capture. A missing observation can mean that
the recorder missed a refresh. It does not by itself prove a display
drop. The run fails if screen coverage is incomplete, even when every
sampled pair matches.

### Check the Firefox window on Windows

For Chrome use `--browser chrome --clear-height 1080 --chrome-screencast`
with the same clipped seek fixture. This records full-size JPEGs at quality
90 from every DevTools screencast notification. Keep the original frame
numbers when comparing `pairs.txt` to the JPEGs. Compression can finish
out of order. Two 16-pixel corner markers update about every 20 ms so
Chrome keeps sending screenshots during pauses. Both are outside the
counter strips. Recording stops before the event log is copied to Node.
If Chrome shutdown or JPEG decoding fails, `pending.json` keeps the
unverified counters, capture metadata and marker count. Such a recording
cannot pass. The completed `timing.json` replaces this provisional file.
`timing.json` includes the marker update count (`screencast.markerChanges`),
the capture times in milliseconds
(`screencast.frameMs`), arrival times in seconds (`receiptSeconds`) and
the list of original frame numbers in capture order (`order`). The screen
check uses that order and the capture clock. Equal or missing timestamps
invalidate the recording. Chrome can stop sending updates on a static
image, including during the paused seek. A recording gap over 60 ms
fails the screen check even if every submitted transition is present.
Check `screen.late` separately for intervals during continuous playback.

For an independent reading, add `--clear-height 1080 --firefox-window`
to the clipped Firefox command above. This opens a dedicated Firefox
test window at 100% scaling. Keep it visible, unobstructed and at its
original size. Use Python 3.11 or newer with NumPy. The probe samples
a 48-pixel strip of the test window about every 5 ms, without saving
screenshots. The gap between the counters contains white and black
reference patches so a blank window fails even when it is entirely white.
Only the generated clear fixture is supported.

`surface.csv` records monotonic sample times in milliseconds, a marker
score (the lower of white brightness and inverted black brightness,
minimum 240 on every sample), and both counter readings. `pairs.txt` uses seconds
relative to probe start. `screen.longestSampleMs` measures recorder gaps.
With complete coverage and valid timestamps, `screen.late` reports gaps
over 60 ms between distinct window pictures during continuous playback.
Otherwise it is null because request boundaries cannot be assigned
reliably. If only pictures are missing, `screen.partial` reports a
separate count and late intervals for adjacent changes whose positions
are identical in every possible alignment. Ambiguous visits and intervals
across a missing picture are excluded. Partial coverage always fails.
Both recorder and playback gaps over 60 ms fail the run.
Window pixels describe the browser surface. Physical display timing
still needs separate device testing.

For a separate diagnostic run, add `--firefox-refresh` to
`--firefox-window`. A third counter increments once per animation callback
independently of the player. It adds a small amount of drawing work.
The `refresh` column in `surface.csv` is a one-based index into
`timing.json` → `refresh.callbacks` (page time in ms). Compare elapsed
times within each clock. Their absolute origins differ. `refresh.observed`
counts distinct readings. `refresh.skipped` counts callback IDs absent
between the first and last reading. A missing ID can mean either a browser
update that never reached the window or a missed sample. This counter
cannot establish physical display timing. An unreadable, reversed or
frozen reference invalidates the diagnostic run. All player and screen
checks still apply, including the 60 ms limit.

For a video-only control, repeat that Windows command with
`--firefox-native-control`, keeping `--firefox-refresh`, the clip, ASS path,
player and seek interval identical. Use the regular clipped sequence with
an interval of at most 1000 ms. Use a fresh output folder per trial. Run
control, ASS, ASS, control to expose changes in machine load. The control
uses the same player and seek schedule without installing the ASS plugin.
It writes `native-control.json`, never an ASS verdict. The overlay column
must be zero throughout. A nonzero exit can mean the control itself stuttered.
Check `valid` before using its numbers and `cadencePassed` for the
60 ms, skipped-picture and decoder-drop checks.

Compare `cadence` in the control and ASS reports. Both use the video bar
alone, merge repeated readings and count intervals within each visit. The
first transition after the initial pause is excluded from elapsed times.
`first` lists the first visible picture for each visit and `exact` counts
matches to the sample containing the target. A clipped preview may start
one sample later. Missing visits, ambiguous order, bad clocks or a visit
without a playback interval invalidate this comparison. Use `skipped` for
jumps over intermediate pictures and `late` for observed intervals above
60 ms. These are window samples. A missing picture may be a missed read.
The ASS verdict still requires all original timing and pixel checks.

Each entry in `paints` records the last callback ID at commit as `refresh`.
For consecutive commits with IDs A and B, callbacks A+1 through B ran
between them, even if the millisecond timestamps tie. Check which of these
IDs appear in the surface samples. A callback alone cannot establish
that Windows displayed the corresponding picture. A missing, reversed or
impossible ID fails the probe and its paint index appears in
`refresh.invalidPaints`.

The probe also writes `beginMs` for the start of each sample. Each late
interval lists the zero-based sample indices `from` and `to` and the change
in callback IDs (`refreshSteps`). `observedSpanMs` runs from the end of
the first read of the old picture to the start of its last read, or zero
for a single sighting. It excludes time spent sampling the endpoints.
It cannot rule out changes between samples and never lowers `gapMs`.

### Live seeks in the player with Clear Key

Use the sibling `nomercy-player-web` checkout with its video player dependencies
installed and the matching local engine and worker built. Use Node 22.23 or 24,
Python 3 with NumPy, FFmpeg and ffprobe, Shaka Packager, Chrome and the engine's
Playwright Firefox. From the libass repository run

~~~sh
python conformance/tools/frame-counter/check-protected-player.py build/seek-results --packager /path/to/packager
~~~

Use a fresh output directory for each run. Both browsers run even if the first
one reports a mismatch. Add `--browser firefox` or `--browser chrome` to run
one. The script generates a synthetic video-only 720p counter and its ASS,
packages the same samples with and without encryption, then removes the
temporary media and screenshots. Shaka must use `--clear_lead 0`. The checker
verifies the encrypted byte counts of every sample in each fragment before
playback. It expects this generated format only.

To inspect screenshots with existing generated inputs, run

~~~sh
node conformance/tools/frame-counter/check-player-seeks.mjs build/seek-detail \
  --browser firefox --clip clear.mp4 --clearkey-clip protected.mp4 --ass counter.ass
~~~

For protected seeks, `seeks[].drops` splits the browser counter into
three intervals. `toSeeked` covers the request through the seeked event.
`toFirstCallback` covers the following interval through the first video
callback. `afterFirstCallback` covers the remaining time until the next
request or the end of playback. Counter changes alone cannot prove
which pictures appeared on the display. Without a callback or consistent
counter readings the breakdown is omitted. Any reported drop still fails
the full test. The requested and seeked rows in `calls` end with the
length of `history` at that event to resolve equal timestamps.

For these runs, `history` rows contain the request time, media time in
milliseconds, rate, discontinuity, playback position in seconds, pause
state, expected display time, presented count, submission time, total
video frames and dropped frames. Each `commits` row records the start
time, requested media time, frame kind and end time. All wall-clock
values use the page performance clock in milliseconds. Use these events
to investigate a mismatch. A commit alone cannot confirm visibility.

Compare `matching` with `captured` for screenshots and `alwaysAligned`
with `distinct` for video codes. A code in `mismatchedFrames` had a blank
or wrong overlay at least once, even if a later screenshot matched. The
continuous test lists unseen codes separately in `missingFrames`. During
seeks the same code can appear on more than one visit. A mismatch on
either visit fails that code. All original samples count toward the verdict.

The actual ASS plugin runs with ten transport seeks spaced 500 ms apart.
A separate playback starts at 5 seconds and runs continuously for six
seconds of media time. Use `--continuous` with the Node command for this
second test. Chrome records compositor updates in this mode. Firefox samples
the page. The ten-seek test samples the page in both browsers.
Continuous playback requires every counter from 119 through 263. Missing
numbers are recorded in `missingFrames`. A screenshot gap alone cannot
distinguish a skipped video picture from a missed screenshot.

Send the generated `inputs.json` and all `*-timing.json` and `*-pairs.txt`
files, including those with `continuous` in their name. A mismatch,
missing counter, gap in continuous coverage, unconfirmed target, reported
drop, protected frame read or page error makes
the command fail. The command keeps the numeric results on failure.
`calls` records event name, page clock in milliseconds, playback seconds,
seeking state and event detail. Requests and seek completions also include
the cumulative total and dropped frame counts. `sampleBoundsMs` brackets each
seek screenshot on the page clock. For row i the bounds are i and i + 1.
`observations` identifies the first screenshot of each target window taken
entirely after its seeked event and before the next request. A screenshot
crossing a boundary still counts towards alignment. For each valid seek,
`transitions` records the first captured jump of at least 12 pictures into
the target window, even if the capture overlaps seeked. It is null for a
seek with no identifiable jump. Its `blanksBefore` lists earlier rows with
a readable picture and a zero overlay whose capture ended after the request.
The jump row has its own overlay counter. Both the earlier blanks and the
jump itself still count in the full verdict. `retainedOverlays`
identifies consecutive screenshots where the video jumps by at least 12
pictures into the target window while the same nonzero subtitle counter
remains visible and disagrees with the new picture. This also covers a
screenshot overlapping the seeked event. The row still counts once under
early or late. Empty layers are reported separately. Continuous playback
also rejects counter reversals, reported by row in `reversals`.
`paintFromSeekedMs` measures submission to
the canvas against the native event. Only the screenshot pairs measure the
visible difference. Page screenshots sample playback and can skip pictures.
Report dropped frames separately. These synthetic tests do not establish
commercial DRM compatibility or physical TV timing.

## Renderer replay on Android

Use an authorized test device and the Android device test APK built from
the revision being measured. The test package is separate from the player.
The replay uses the original full tracks and the original `fonts-used/`
manifest to match the TV inputs. It needs Python 3 and adb.

```sh
./gradlew :engine-kmp:assembleAndroidDeviceTest
adb -s SERIAL install -t -r engine-kmp/build/outputs/apk/androidTest/engine-kmp-androidTest.apk
python conformance/tools/frame-counter/ep-profile.py INPUTS RESULTS --serial SERIAL
```

To check the 897 timestamps from the Nokia 8000 scene, including the
120995 to 121037 ms transition, build the test APK with the optional
direct surface. Start with the same staged libass binaries as the TV
build. On a separate test device or emulator run

```sh
python native/scripts/build-tv-surface.py
./gradlew :engine-kmp:assembleAndroidDeviceTest
adb -s SERIAL install -t -r engine-kmp/build/outputs/apk/androidTest/engine-kmp-androidTest.apk
python conformance/tools/frame-counter/ep-profile.py INPUTS RESULTS --serial SERIAL --surface compare-packed --scene
```

`--scene` selects pictures 2839 through 3735 on the zero-based
24000/1001 grid. A single missing or shifted millisecond fails the check.
`compare-packed` keeps a 1920 × 1080 texture in memory and updates only
the rectangles sent by the direct renderer. It compares all 2,073,600
pixels on every picture against the Kotlin compositor running on a
separate libass instance. It checks the original and stamped tracks.
The counter pass also requires the exact stamp at every timestamp.

Add `--scene-counters` to that command for the moving sign regression.
The complete counter track exceeds the 4 MiB read-ahead indexing limit.
The additional pass keeps the original script intact and inserts just the
counter events overlapping this scene. The script checks the original
bytes against the full track before filtering. The generated track stays
in memory on the host. Its hash is stored under `scene-counter`.

The original and scene-only passes must both reuse queued pictures at
120995 and 121037 ms. The full counter pass still checks all 897 pictures
and stamps even when it runs on demand. Check `scene-counter.csv` for the
additional pixel, stamp and queue results. These CPU checks exclude video
decoding, composition on the display and smoothness during playback.

For each frame, `uploads` counts the contiguous writes and `upload_pixels`
sums their areas, including erasure of the previous image. These are CPU
copies into the test texture. No GL calls or display events are timed.
`plan_ns` measures preparation of the rectangles and staging block.
Preview packs the largest batch first. When that rectangle fits in full,
it adds any remaining whole rectangles that fit in the unused space.
The draw consumes these disjoint regions before reusing the block.
`staged_pixels` counts pixels packed during preview. `draw_copy_pixels`
counts the remaining pixels copied into the staging block during submission.
Full rows and single-row uploads need neither copy.

Inspect `verified_pixels` and `replayed` in both CSV files. The latter is
true when the frame came from the read-ahead queue. Zero hits means the
run only checked on-demand rendering. The probe runs preview work
synchronously after each comparison. The reported render time excludes
packing, transfers, preview work and reference rendering. The two
renderers and the full reference buffer require additional memory.
Use the normal player suite for memory, pacing and physical display tests.

Run each revision twice in A/B then B/A order on the same device. Keep
the Git revisions alongside the results. The script stages inputs under
a unique private test directory, removes them after the run and saves
`sha256.json`, `unstamped.csv` and `counter.csv`. The output contains
hashes and numbers only. The windows are 52–95.2, 118.4–121.27 and
200–235 seconds on the zero-based clock. The last window covers both
the seek target and the reported trace positions.

Each row records the media time, image count, change flag, native render
including image transfer, and composition time. Durations are nanoseconds.
Unchanged frames skip composition. A pixel hash is sampled on every 24th
row if redrawn. In the counter pass the test reads all 16 squares on every
frame, retains the last stamp on an unchanged frame and fails on a wrong or
unreadable stamp. The unstamped pass uses -1 as the missing stamp.

This is unpaced renderer work. It excludes video decode, surface upload,
scheduling, playback and physical display. To measure visible timing, record
both stamps during playback. The moving sign can obscure the large video
stamp. The new pattern adds two independent copies above the digits,
one inverted. With `--pattern`, at least two of the three video codes must
agree. The reader reports recoveries and leaves ambiguous frames unreadable.
A blank frame with three black or three white strips cannot count as a
match. A real frame zero has a white inverse strip. Compare the number of
distinct codes and the gaps with the offset. A forward jump can come from
a seek, a dropped frame or the recorder. Only pixels from the same frame
are used. Omit `--pattern` for older videos.
For a full-frame 1920×1080 recording of the new pattern use

```sh
python conformance/tools/frame-counter/read-offsets.py RECORDING --crop-left 20,130,512,32 --crop-right 748,130,512,32 --scale 1.5 --pattern --quiet --pairs pairs.txt
```

Use scale 1 for 1280×720. Adjust `--offset` for letterboxing. Keep the
first video PTS, app, player and engine revisions with the capture.
