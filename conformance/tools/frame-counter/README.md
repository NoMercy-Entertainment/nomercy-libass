# Episode frame counter

These tools use the renderer inputs supplied for issue #11. Unpack the trusted
bundle outside the source tree. Keep the tracks, fonts, video and recordings
private. Use a new directory for each run. Python 3, FFmpeg and ffprobe are
required for the reference video. Install numpy and fonttools in your Python
environment.

The browser no longer decodes a parallel counter or draws video into the
subtitle layer. The historic browser harness is available at de6b05e.
The reference and Android tools below remain independent of it.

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

Add `--scene CLIP --scene-start SECONDS` to show a clip you may use for up
to three minutes, with the test pattern everywhere else. `--tone` adds a
simulated sound track. Cue times stay those of the subtitle track.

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
